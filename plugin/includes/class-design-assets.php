<?php
/**
 * Design assets produced by the HTML → Elementor converter:
 *
 * 1. Page-scoped CSS: styling Elementor has no control for (pseudo-elements,
 *    gradient text, keyframes, ...) stored per page and printed only on that page.
 *    Used when Elementor Pro (per-element Custom CSS) is not available.
 * 2. HTML blocks: user-approved fallbacks for parts that cannot be expressed with
 *    native widgets, rendered through the [pressagent_block id="..."] shortcode.
 */
defined( 'ABSPATH' ) || exit;

class PressAgent_Design_Assets {

	const CSS_META   = '_pressagent_page_css';
	const BLOCK_TYPE = 'pa_html_block';

	public static function init() {
		add_action( 'init', array( __CLASS__, 'register_block_type' ) );
		add_shortcode( 'pressagent_block', array( __CLASS__, 'render_block' ) );
		add_action( 'wp_enqueue_scripts', array( __CLASS__, 'enqueue_page_css' ), 99 );
	}

	/* ------------------------------------------------------------------ CSS */

	public static function sanitize_css( $css ) {
		$css = (string) $css;
		// CSS is printed inside <style>; never allow it to close the tag or open markup.
		$css = str_replace( '<', '', wp_unslash( $css ) );
		$css = preg_replace( '/\bexpression\s*\(/i', '', $css );
		$css = preg_replace( '/javascript\s*:/i', '', $css );
		return trim( $css );
	}

	public static function get_page_css( $page_id ) {
		return array(
			'page_id' => absint( $page_id ),
			'css'     => (string) get_post_meta( absint( $page_id ), self::CSS_META, true ),
		);
	}

	public static function set_page_css( $page_id, $css, $mode = 'replace' ) {
		$page_id = absint( $page_id );
		if ( ! $page_id || ! get_post( $page_id ) ) {
			return new WP_Error( 'invalid_page', 'Page not found.', array( 'status' => 404 ) );
		}
		if ( ! current_user_can( 'edit_post', $page_id ) ) {
			return new WP_Error( 'forbidden', 'You cannot edit this page.', array( 'status' => 403 ) );
		}
		$css = self::sanitize_css( $css );
		if ( 'append' === $mode ) {
			$css = trim( (string) get_post_meta( $page_id, self::CSS_META, true ) . "\n" . $css );
		}
		if ( '' === $css ) {
			delete_post_meta( $page_id, self::CSS_META );
		} else {
			update_post_meta( $page_id, self::CSS_META, wp_slash( $css ) );
		}
		if ( class_exists( 'PressAgent_Generic_Settings' ) ) {
			PressAgent_Generic_Settings::purge_cache( 'all' );
		}
		return array( 'page_id' => $page_id, 'bytes' => strlen( $css ) );
	}

	public static function enqueue_page_css() {
		if ( ! is_singular() ) {
			return;
		}
		$css = get_post_meta( get_queried_object_id(), self::CSS_META, true );
		if ( ! $css ) {
			return;
		}
		wp_register_style( 'pressagent-page-css', false, array(), PRESSAGENT_VERSION );
		wp_enqueue_style( 'pressagent-page-css' );
		wp_add_inline_style( 'pressagent-page-css', self::sanitize_css( $css ) );
	}

	/* -------------------------------------------------------- HTML blocks */

	public static function register_block_type() {
		register_post_type(
			self::BLOCK_TYPE,
			array(
				'label'           => __( 'PressAgent HTML blocks', 'pressagent' ),
				'public'          => false,
				'show_ui'         => true,
				'show_in_menu'    => false,
				'supports'        => array( 'title', 'editor' ),
				'capability_type' => 'page',
				'map_meta_cap'    => true,
			)
		);
	}

	/**
	 * @return array|WP_Error
	 */
	public static function save_block( $html, $css = '', $title = '', $block_id = 0 ) {
		if ( ! current_user_can( 'edit_pages' ) ) {
			return new WP_Error( 'forbidden', 'Creating HTML blocks requires edit_pages.', array( 'status' => 403 ) );
		}
		$html = (string) wp_unslash( $html );
		// Without unfiltered_html the markup is filtered like any post content.
		if ( ! current_user_can( 'unfiltered_html' ) ) {
			$html = wp_kses( $html, self::allowed_html() );
		}
		$postarr = array(
			'post_type'    => self::BLOCK_TYPE,
			'post_status'  => 'publish',
			'post_title'   => sanitize_text_field( $title ? $title : 'PressAgent block' ),
			'post_content' => $html,
		);
		if ( $block_id ) {
			$existing = get_post( absint( $block_id ) );
			if ( ! $existing || self::BLOCK_TYPE !== $existing->post_type ) {
				return new WP_Error( 'invalid_block', 'HTML block not found.', array( 'status' => 404 ) );
			}
			$postarr['ID'] = absint( $block_id );
		}
		// Keep the markup exactly as given (kses already applied above when required).
		kses_remove_filters();
		$id = $block_id ? wp_update_post( wp_slash( $postarr ), true ) : wp_insert_post( wp_slash( $postarr ), true );
		kses_init_filters();
		if ( is_wp_error( $id ) ) {
			return $id;
		}
		update_post_meta( $id, '_pressagent_block_css', wp_slash( self::sanitize_css( $css ) ) );
		return array(
			'block_id'  => $id,
			'shortcode' => sprintf( '[pressagent_block id="%d"]', $id ),
			'edit_url'  => get_edit_post_link( $id, 'raw' ),
		);
	}

	public static function render_block( $atts ) {
		$atts = shortcode_atts( array( 'id' => 0 ), $atts, 'pressagent_block' );
		$post = get_post( absint( $atts['id'] ) );
		if ( ! $post || self::BLOCK_TYPE !== $post->post_type || 'publish' !== $post->post_status ) {
			return '';
		}
		$css = (string) get_post_meta( $post->ID, '_pressagent_block_css', true );
		$out = '';
		if ( '' !== $css ) {
			$out .= '<style id="pa-block-' . esc_attr( $post->ID ) . '">' . self::sanitize_css( $css ) . '</style>';
		}
		$author_can_unfiltered = user_can( (int) $post->post_author, 'unfiltered_html' );
		$out .= $author_can_unfiltered ? $post->post_content : wp_kses( $post->post_content, self::allowed_html() );
		return $out;
	}

	private static function allowed_html() {
		$allowed = wp_kses_allowed_html( 'post' );
		$svg     = array(
			'class' => true, 'viewbox' => true, 'fill' => true, 'stroke' => true, 'stroke-width' => true,
			'stroke-linecap' => true, 'stroke-linejoin' => true, 'xmlns' => true, 'width' => true, 'height' => true,
			'aria-hidden' => true, 'role' => true, 'focusable' => true,
		);
		$allowed['svg']      = $svg;
		$allowed['path']     = array( 'd' => true, 'fill' => true, 'stroke' => true, 'class' => true );
		$allowed['circle']   = array( 'cx' => true, 'cy' => true, 'r' => true, 'fill' => true, 'stroke' => true );
		$allowed['rect']     = array( 'x' => true, 'y' => true, 'width' => true, 'height' => true, 'rx' => true, 'fill' => true );
		$allowed['g']        = array( 'fill' => true, 'stroke' => true, 'transform' => true );
		$allowed['line']     = array( 'x1' => true, 'y1' => true, 'x2' => true, 'y2' => true, 'stroke' => true );
		$allowed['polyline'] = array( 'points' => true, 'fill' => true, 'stroke' => true );
		$allowed['polygon']  = array( 'points' => true, 'fill' => true, 'stroke' => true );
		foreach ( array( 'section', 'article', 'header', 'footer', 'div', 'span', 'a', 'ul', 'li', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6' ) as $tag ) {
			if ( isset( $allowed[ $tag ] ) ) {
				$allowed[ $tag ]['class'] = true;
				$allowed[ $tag ]['style'] = true;
				$allowed[ $tag ]['dir']   = true;
			}
		}
		return $allowed;
	}
}
